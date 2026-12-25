import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GitHubGrants } from "../manager/auth/grants.ts";
import { createPolicyRoutes } from "../manager/server/policies.ts";
import { describePolicyIssues } from "../../packages/control/activity/policy.ts";
import { createPool } from "../../packages/control/store/operations.ts";
import { defaultPodResourceCeiling } from "../../packages/control/store/runner-resources.ts";
import { SqliteControlStore } from "../../packages/control/store/sqlite.ts";
import { describeActivity } from "./activity-model.ts";
import { FleetCeilingMeter } from "./fleet-capacity.tsx";
import type { ContainerRow, Pool } from "./fleet-model.ts";
import { PoolsPanel } from "./fleet-view.tsx";
import { queries } from "./queries.ts";
import { RunnerDiagnostics } from "./runner-detail.tsx";
import { ResourceLimitFields } from "./runner-resource-fields.tsx";
import { RunnerSizing } from "./savings.tsx";
import { describeScalingClamps } from "./settings-model.ts";
import type { PoolJobInsightsView } from "./usage-model.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

function visibleText(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripMarkdownCode(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, " ").replace(/`[^`]*`/g, " ");
}

function renderWithoutCeiling(element: ReactElement): string {
  const html = renderToStaticMarkup(element);
  expect(visibleText(html).toLowerCase()).not.toContain("ceiling");
  return html;
}

test("operator-facing UI components and messages use maximum wording instead of ceiling", () => {
  const meter = (
    runners: number,
    fleetCeiling: number | null,
    applicationQuota: number,
    observedRunners = runners,
  ) =>
    renderWithoutCeiling(
      <FleetCeilingMeter
        snapshot={{ inFlightRunners: runners, observedRunners }}
        fleetCeiling={fleetCeiling}
        applicationQuota={applicationQuota}
      />,
    );
  const meterStates = [
    meter(0, null, 10),
    meter(0, 0, 10),
    meter(10, 10, 12),
    meter(17, 20, 18, 16),
    meter(2, 20, 25),
  ];
  for (const html of meterStates)
    expect(html.toLowerCase()).not.toContain('aria-label="fleet ceiling');
  expect(meterStates[0]).toContain("Maximum not set");
  expect(meterStates[1]).toContain("Maximum set to 0");
  expect(meterStates[2]).toContain("At the maximum");
  expect(meterStates[3]).toContain("Close to the maximum (85% or more)");

  const pool: Pool = {
    id: "pool-a",
    revision: 2,
    name: "Pool A",
    queue: "ci-linux",
    region: "DE",
    status: "observed",
    desired: 2,
    inFlight: 2,
    observed: 2,
    lastObservedAt: null,
    capped: { requested: 4, maximum: 2 },
    control: {
      policyNotice: {
        at: 0,
        issues: ["missing-pool-ceiling", "missing-fleet-ceiling"],
      },
    },
    podCeiling: defaultPodResourceCeiling,
    agentsReadable: true,
    queueAgents: [],
    runners: [
      {
        id: "r1",
        name: "ci-01",
        state: "ready",
        release: "0.2.0",
        digest: null,
        resourceLimits: { cpuMillis: 2_000, memoryMiB: 4_096 },
        pods: [
          {
            id: "pod-1",
            region: "DE",
            firstSeenAt: null,
            status: "running",
            agent: null,
            reported: null,
            cpuCores: 0.5,
            cpuLimitCores: 8,
            ramBytes: 512 * 2 ** 20,
            ramLimitBytes: 32 * 2 ** 30,
            ephemeralBytes: null,
            ephemeralLimitBytes: null,
            egressBytesPerSecond: null,
            containers: [
              {
                id: "c1",
                name: "runner",
                ready: true,
                restarts: 0,
                exitCode: null,
              },
            ],
          },
        ],
      },
    ],
  };
  const poolHtml = renderWithoutCeiling(
    <PoolsPanel
      pool={pool}
      status=""
      actions={{
        deleting: new Set(),
        power: {
          changes: new Map(),
          gates: undefined,
          allowed: () => false,
          change: () => {},
        },
      }}
    />,
  );
  expect(poolHtml).toContain(
    "no maximum runners limit is set and no fleet maximum runners limit is set",
  );
  expect(poolHtml).toContain("maximum runners right now is 2");

  const row: ContainerRow = {
    key: "r1:pod-1:c1",
    worker: "ci-01",
    state: "Idle",
    pool,
    runner: pool.runners![0]!,
    pod: pool.runners![0]!.pods[0]!,
    container: pool.runners![0]!.pods[0]!.containers[0]!,
    agent: null,
  };
  const detailHtml = renderWithoutCeiling(<RunnerDiagnostics row={row} />);
  expect(detailHtml).toContain("CPU used / limit");
  expect(detailHtml).toContain("Memory used / limit");
  expect(detailHtml).not.toContain("CPU used / Bunny pod maximum");
  expect(detailHtml).not.toContain("RAM used / Bunny pod maximum");

  for (const [mode, expectedLabel] of [
    ["supervisor", "Enforced by runner"],
    ["cgroup-v2", "Enforced by Linux"],
    ["none", "Not enforced (Bunny&#x27;s maximum applies)"],
  ] as const) {
    const reportedRow: ContainerRow = {
      ...row,
      pod: {
        ...row.pod,
        reported: {
          receivedAt: 1,
          memoryBytes: 1024,
          memoryPressure: null,
          oomKills: 0,
          throttledSeconds: 0,
          buildsBytes: 0,
          leftovers: [],
          limitEnforcement: mode,
          job: null,
        },
      },
    };
    const reportedHtml = renderWithoutCeiling(
      <RunnerDiagnostics row={reportedRow} />,
    );
    expect(reportedHtml).toContain(expectedLabel);
  }

  const limits = (cpuMillis: number) =>
    renderWithoutCeiling(
      <ResourceLimitFields
        ceiling={defaultPodResourceCeiling}
        limits={{ cpuMillis, memoryMiB: 4_096 }}
        prefix="p"
        maxRunners={2}
      />,
    );
  // An ordinary limit has nothing to warn about.
  limits(2_000);
  expect(limits(7_500)).toContain("Close to Bunny&#x27;s maximum");
  expect(limits(9_000)).toContain("Above Bunny&#x27;s maximum");

  const sizingKey = [
    "savings",
    "/v1/analytics?range=7d&group=runner&metrics=cpuPeak,ramPeak&pool=pool-term",
  ];
  queries.setQueryData(sizingKey, {
    reports: {},
    seriesLimited: [],
    events: [],
    moreEvents: false,
  });
  cleanup.push(() =>
    queries.removeQueries({ queryKey: sizingKey, exact: true }),
  );
  const insights: PoolJobInsightsView = {
    poolId: "pool-term",
    jobCount: 3,
    maxPeakMemoryBytes: 8 * 1024 ** 3,
    p95PeakMemoryBytes: 8 * 1024 ** 3,
    avgCpuCores: 4,
    maxCpuCores: 4,
    oomKills: 1,
    throttledSeconds: 8,
    throttledJobs: 2,
    avgCheckoutSeconds: 1,
    avgArtifactSeconds: 1,
    maxDiskGrowthBytes: 0,
  };
  const sizingHtml = renderWithoutCeiling(
    <RunnerSizing
      poolId="pool-term"
      runners={[]}
      podCeiling={{ cpuMillis: 4_000, memoryBytes: 8 * 1024 ** 3 }}
      jobInsights={insights}
    />,
  );
  expect(sizingHtml).toContain("Bunny&#x27;s maximum CPU");
  expect(sizingHtml).toContain("Bunny&#x27;s maximum memory");

  expect(
    describePolicyIssues(
      ["missing-pool-ceiling", "missing-fleet-ceiling"],
      "pool-a",
    ).toLowerCase(),
  ).not.toContain("ceiling");
  const activity = {
    at: 1,
    kind: "operation" as const,
    poolId: "pool-a",
    actor: "system:control-loop",
  };
  for (const scope of ["pool", "fleet"]) {
    const deferred = describeActivity({
      ...activity,
      action: "scale",
      operation: {
        id: "op1",
        phase: "deferred",
        reason: "loop",
        target: { runners: 3 },
        errorCode: `${scope}-ceiling`,
        finished: true,
        uncertain: false,
        lastOutcome: `${scope}-ceiling`,
      },
    });
    expect(deferred.toLowerCase()).not.toContain("ceiling");
    expect(deferred).toContain(`${scope} maximum runners reached`);
  }
  expect(
    describeActivity({
      ...activity,
      action: "replace-runner",
      operation: {
        id: "op3",
        phase: "needs_attention",
        reason: "upgrade",
        target: {},
        errorCode: "upgrade-smoke-failed",
        finished: true,
        uncertain: true,
        lastOutcome: "upgrade-smoke-retry-requested",
        smokeRetry: { actor: "github:1234", at: 1 },
      },
    }),
  ).toMatch(
    /started by automatic scaling\. Smoke check retry requested by GitHub user 1234\.$/,
  );

  const clamps = describeScalingClamps(
    {
      scaling: { mode: "fixed", fixedCount: 5 },
      effectiveScaling: { mode: "fixed", fixedCount: 2 },
      operatingMaximum: 2,
      adminCeiling: 2,
      effectiveOperatingMaximum: 2,
    },
    { fixedCount: "Number of runners" },
  );
  expect(clamps).toEqual([
    "Number of runners is saved as 5, limited to 2 by both Maximum runners and Maximum runners right now.",
  ]);
});

test("policy schedule validation message uses maximum runners right now while preserving error code", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminology-policy-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SqliteControlStore(join(dir, "store.sqlite"), undefined, {
    synchronous: "OFF",
  });
  cleanup.push(() => store.close());
  store.applyMigrations(store.claimLease("terminology-test", 60_000)!);
  await createPool(store, {
    poolId: "pool-a",
    orgSlug: "org",
    clusterId: "cluster",
    queueId: "queue",
    queueKey: "ci-linux",
    region: "DE",
    registryId: "1",
    namePattern: "ci-%02d",
    encryptedAgentToken: new Uint8Array([1]),
    desiredVersion: "0.2.0",
    image: {
      namespace: "jatmn",
      name: "runner",
      digest: `sha256:${"b".repeat(64)}`,
    },
    adminCeiling: 2,
    scalingJson: JSON.stringify({
      mode: "fixed",
      fixedCount: 1,
      shutdownQuietMinutes: 0,
      runnerRefreshMinutes: null,
    }),
    actorId: "1234",
    now: Date.now(),
    namePrefix: "ci-",
  });
  const route = createPolicyRoutes({
    readPrincipal: async () => ({
      githubUserId: 1234,
      login: "admin",
      role: "admin",
    }),
    grants: new GitHubGrants("1234:admin:*"),
    store,
  });
  const settings = (await (
    await route(new Request("https://example.invalid/v1/pools/pool-a/settings"))
  ).json()) as {
    settings: { settingsVersion: string };
  };
  const response = await route(
    new Request("https://example.invalid/v1/pools/pool-a/schedule", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        settingsVersion: settings.settings.settingsVersion,
        schedule: {
          timeZone: "UTC",
          weekdays: [1],
          startMinute: 480,
          endMinute: 1080,
          openingTarget: 3,
        },
      }),
    }),
  );
  expect(response.status).toBe(422);
  expect(await response.json()).toEqual({
    error: "exceeds-operating-maximum",
    field: "openingTarget",
    message: "Enter at most 2, the pool's maximum runners right now.",
  });
});

test("operator documentation prose avoids ceiling wording and defines the limits glossary", () => {
  const root = resolve(import.meta.dir, "../..");
  const docs = [
    "README.md",
    "docs/managed-deployment.md",
    "docs/provider-capabilities.md",
    "docs/quickstart.md",
    "docs/remote-builder.md",
    "docs/runner-limits.md",
    "apps/web/README.md",
    "apps/manager/server/README.md",
    "packages/control/activity/README.md",
    "packages/control/engine/README.md",
    "packages/control/loop/README.md",
  ];
  for (const relativePath of docs) {
    const content = readFileSync(join(root, relativePath), "utf8");
    const prose = stripMarkdownCode(content);
    expect(
      prose,
      `${relativePath} should not use "ceiling" in operator prose`,
    ).not.toMatch(/\bceilings?\b/i);
  }

  const managed = readFileSync(
    join(root, "docs/managed-deployment.md"),
    "utf8",
  );
  expect(managed).toContain("## Limits glossary");
  for (const term of [
    "Maximum runners",
    "Maximum runners right now",
    "Fleet maximum runners",
    "Maximum CPU",
    "Maximum memory",
  ])
    expect(managed).toContain(`**${term}**`);

  const readme = readFileSync(join(root, "README.md"), "utf8");
  expect(readme).toContain("docs/managed-deployment.md#limits-glossary");
});
