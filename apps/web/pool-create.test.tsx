import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { GitHubGrants } from "../manager/auth/grants.ts";
import { createOperationRoutes } from "../manager/server/operations.ts";
import { SecretBox } from "../../packages/control/engine/secrets.ts";
import { defaultPodResourceCeiling, minimumPodResourceCeiling } from "../../packages/control/store/runner-resources.ts";
import { SqliteControlStore } from "../../packages/control/store/sqlite.ts";
import { describeBunnyRegionCode, formatBunnyRegion, groupBunnyRegions } from "./bunny-regions.ts";
import {
  buildCreatePoolPayload, defaultRunnerSize, filterPickerChoices, imageDigestPath,
  imageRepositoriesPath, imageTagsPath, queueDefaults, resolveCreateResourceLimits,
  summarizePoolCreate, validatePoolCreateField,
} from "./pool-create-model.ts";
import { CreatePool, SearchablePicker, type SetupOptions } from "./pool-create.tsx";
import { policyFromFields } from "./settings-model.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

const admin = { githubUserId: 1234, login: "admin", role: "admin" } as const;
const grants = new GitHubGrants("1234:admin:*");
const session = { csrfToken: "tok", capabilities: { installation: ["create-pool"], pool: [] } };
const fakeDialog = {
  open: true,
  setAttribute() {},
  removeAttribute() {},
  addEventListener() {},
  removeEventListener() {},
} as unknown as HTMLDialogElement;

const sampleChoices: SetupOptions = {
  clusters: [{ id: "11111111-1111-4111-8111-111111111111", name: "Primary CI" }],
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
  expect(formatBunnyRegion({ id: "LA", name: "LA", hasCapacity: true })).toEqual({
    value: "LA",
    code: "LA",
    shortLabel: "Los Angeles, US (LA)",
    label: "Los Angeles, US (LA)",
    hasCapacity: true,
    group: "North America",
  });
  expect(formatBunnyRegion({ id: "DE", name: "DE", hasCapacity: true }).label).toBe("Frankfurt, DE (DE)");
  expect(formatBunnyRegion({ id: "SG", name: "SG", hasCapacity: false }).label).toBe("Singapore, SG (SG) — capacity unavailable");
  // Unknown codes never produce repeated "ZZ (ZZ)" labels.
  expect(formatBunnyRegion({ id: "ZZ", name: "ZZ", hasCapacity: true })).toMatchObject({
    shortLabel: "ZZ",
    label: "ZZ",
    group: "Other",
  });
  expect(formatBunnyRegion({ id: "XX", name: "New Region", hasCapacity: true })).toMatchObject({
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
  expect(grouped.map((g) => g.group)).toEqual(["North America", "Europe", "Asia-Pacific", "Other"]);
  expect(grouped[0]!.options.map((o) => o.label)).toEqual(["Los Angeles, US (LA)", "New York, US (NY)"]);
  expect(grouped[1]!.options.map((o) => o.label)).toEqual(["Frankfurt, DE (DE)"]);
  expect(grouped[2]!.options.map((o) => o.label)).toEqual(["Sydney, AU (SYD)"]);
  expect(describeBunnyRegionCode("LA", sampleChoices.regions)).toBe("Los Angeles, US (LA)");
});

test("CreatePool renders picker-driven dropdowns, grouped regions, Small default size, summary, and zero ceiling wording or helper buttons", () => {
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

  // Runner size dropdown defaults to Small preset (explicit limits, never silent pod maximum).
  expect(html).toContain('name="runnerSize"');
  expect(html).toMatch(/<option value="small" selected="">Small 1 vCPU \/ 1 GiB \(default\)<\/option>/);
  expect(html).toContain('<option value="standard">Standard 2 vCPU / 4 GiB</option>');
  expect(html).toContain('<option value="heavy">Heavy 4 vCPU / 8 GiB</option>');
  expect(html).toContain('<option value="custom">Custom CPU and memory…</option>');
  expect(html).toContain("1 vCPU · 1 GiB per runner");
  expect(html).toContain("Pool maximum (2 runners): 2 vCPU · 2 GiB");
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
  const submitIdx = html.indexOf('>Create pool</button>');
  expect(summaryIdx).toBeGreaterThan(-1);
  expect(submitIdx).toBeGreaterThan(summaryIdx);
  expect(html).toContain('aria-label="Pool summary"');
});

test("SearchablePicker supports filtering without requiring typing to see options", () => {
  const choices = ["jatmn/magickites-runner", "jatmn/linux-arm64", "ops/base-image"];
  expect(filterPickerChoices(choices, "")).toEqual(choices);
  expect(filterPickerChoices(choices, "RUNNER")).toEqual(["jatmn/magickites-runner"]);
  expect(filterPickerChoices(choices, "jatmn/")).toEqual(["jatmn/magickites-runner", "jatmn/linux-arm64"]);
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

test("runner size defaults to Small and never silently inherits the pod maximum in Custom mode", () => {
  expect(defaultRunnerSize).toBe("small");

  // Default Small preset resolves explicit 1 vCPU / 1 GiB limits.
  expect(resolveCreateResourceLimits({ size: defaultRunnerSize, customCpu: "", customMemory: "" }, defaultPodResourceCeiling))
    .toEqual({ value: { cpuMillis: 1_000, memoryMiB: 1_024 }, label: "Small 1 vCPU / 1 GiB" });

  // Presets clamp cleanly on smaller accounts.
  expect(resolveCreateResourceLimits({ size: "heavy", customCpu: "", customMemory: "" }, minimumPodResourceCeiling))
    .toEqual({ value: { cpuMillis: 1_000, memoryMiB: 4_096 }, label: "Heavy 1 vCPU / 4 GiB (clamped)" });

  // Custom mode refuses blank CPU or memory so Create pool never silently falls back to the pod maximum.
  expect(resolveCreateResourceLimits({ size: "custom", customCpu: "", customMemory: "2048" }, defaultPodResourceCeiling))
    .toMatchObject({ field: "poolLimitCpu" });
  expect(resolveCreateResourceLimits({ size: "custom", customCpu: "2", customMemory: "" }, defaultPodResourceCeiling))
    .toMatchObject({ field: "poolLimitMemory" });
  expect(resolveCreateResourceLimits({ size: "custom", customCpu: "16", customMemory: "2048" }, defaultPodResourceCeiling))
    .toMatchObject({ field: "poolLimitCpu" });
  expect(resolveCreateResourceLimits({ size: "custom", customCpu: "1.5", customMemory: "2048" }, defaultPodResourceCeiling))
    .toEqual({ value: { cpuMillis: 1_500, memoryMiB: 2_048 }, label: "Custom (1.5 vCPU / 2 GiB)" });
});

test("inline validation and pre-create summary track readiness accurately", () => {
  const ctx = { ceiling: defaultPodResourceCeiling, maxRunners: 2, idleMin: "1" };
  expect(validatePoolCreateField("id", "Bad_ID", ctx)).toContain("lowercase");
  expect(validatePoolCreateField("id", "ci-linux", ctx)).toBeUndefined();
  expect(validatePoolCreateField("namePattern", "ci-linux", ctx)).toContain("%02d");
  expect(validatePoolCreateField("namePattern", "ci-linux-%02d", ctx)).toBeUndefined();
  expect(validatePoolCreateField("adminCeiling", "0", ctx)).toContain("1 and 1000");
  expect(validatePoolCreateField("busyTarget", "3", ctx)).toContain("maximum runners (2)");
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
    size: "small",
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
  expect(incomplete.missing).toContain("Bunny region");

  const digest = `sha256:${"a".repeat(64)}`;
  const ready = summarizePoolCreate({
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
    size: "small",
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
  expect(ready.ready).toBe(true);
  expect(ready.missing).toEqual([]);
  expect(ready.regionText).toBe("Los Angeles, US (LA)");
  expect(ready.sizeText).toBe("Small 1 vCPU / 1 GiB");
  expect(ready.capacityText).toBe("Up to 2 runners (2 vCPU / 2 GiB max)");
  expect(ready.imageText).toBe("jatmn/runner:0.4.0 · Org Container Registry");
  expect(ready.digestText).toContain("Verified");
});

test("end-to-end picker-driven Create pool flow discovers options, picks dropdowns without typing, and creates a pool with Small preset limits", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pool-create-e2e-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const store = new SqliteControlStore(join(directory, "store.sqlite"), undefined, { synchronous: "OFF" });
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
    preflightAgentToken: async () => ({ status: "verified", warnings: [], warningDetails: [] }),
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
      listImageRepositories: async () => [{ namespace: "jatmn", name: "runner" }],
      listImageTags: async () => ["0.4.0", "0.3.9"],
      resolveImageDigest: async () => digest,
      createQueueAgentToken: async () => "bkua_generated_token",
    },
  });

  // 1. Form opens: discovers clusters, registries, regions, podCeiling.
  const options = await (await routes(new Request("https://example.invalid/v1/setup/pool-options"))).json() as SetupOptions;
  const chosenCluster = options.clusters![0]!;
  const chosenRegistry = options.releaseRegistryId!;
  const groupedRegions = groupBunnyRegions(options.regions);
  const chosenRegion = groupedRegions[0]!.options[0]!;
  expect(chosenRegion.label).toBe("Los Angeles, US (LA)");

  // 2. Automatically discovers queues for the selected cluster.
  const { queues } = await (await routes(
    new Request(`https://example.invalid/v1/setup/queues?clusterId=${encodeURIComponent(chosenCluster.id)}`),
  )).json() as { queues: Array<{ id: string; key: string }> };
  const chosenQueue = queues[0]!;
  const identity = queueDefaults(chosenQueue.key);

  // 3. Automatically discovers repositories for the selected registry (no prefix needed for Bunny registry).
  const { repositories } = await (await routes(
    new Request(`https://example.invalid${imageRepositoriesPath(chosenRegistry)}`),
  )).json() as { repositories: Array<{ namespace: string; name: string }> };
  const chosenRepo = repositories[0]!;

  // 4. Automatically discovers tags for the picked repository.
  const { tags } = await (await routes(
    new Request(`https://example.invalid${imageTagsPath(chosenRegistry, chosenRepo)}`),
  )).json() as { tags: string[] };
  const chosenTag = tags[0]!;

  // 5. Automatically resolves the Linux AMD64 digest for the picked tag.
  const digestPreview = await (await routes(
    new Request(`https://example.invalid${imageDigestPath(chosenRegistry, chosenRepo, chosenTag)}`),
  )).json() as { digest: string; platform: string };
  expect(digestPreview).toEqual({ digest, platform: "linux/amd64" });

  // 6. Default runner size resolves to Small (1 vCPU / 1 GiB), never blank / full pod ceiling.
  const limits = resolveCreateResourceLimits({ size: defaultRunnerSize, customCpu: "", customMemory: "" }, options.podCeiling);
  if ("error" in limits) throw new Error(limits.error);
  const scaling = policyFromFields({
    mode: "queue", fixedCount: "1", idleMin: "1", busyTarget: "1",
    poolIdleMinutes: "2", shutdownQuietMinutes: "10", runnerRefreshMinutes: "",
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

  // 7. Submit POST /v1/pools and verify the created pool in SQLite has explicit Small limits and region LA.
  const created = await routes(new Request("https://example.invalid/v1/pools", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }));
  expect(created.status).toBe(201);
  const body = await created.json() as { poolId: string; revision: number; scalingPolicy: string };
  expect(body.poolId).toBe("ci-linux");
  expect(body.scalingPolicy).toBe("saved");

  const stored = store.listPools("*").find((pool) => pool.poolId === "ci-linux")!;
  expect(stored.region).toBe("LA");
  expect(stored.queueKey).toBe("ci-linux");
  expect(stored.namePattern).toBe("ci-linux-%02d");
  expect(stored.desiredVersion).toBe("0.4.0");
  expect(stored.runnerResources).toEqual({ limits: { cpuMillis: 1_000, memoryMiB: 1_024 }, overrides: [] });
});
