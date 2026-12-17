import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { defaultPodResourceCeiling } from "../../packages/control/store/runner-resources.ts";
import type { ContainerRow, Pool } from "./fleet-model.ts";
import { RunnerDetail, RunnerDiagnostics } from "./runner-detail.tsx";

function makeRow(
  reported: ContainerRow["pod"]["reported"],
  resourceLimits: ContainerRow["runner"]["resourceLimits"] = {
    cpuMillis: 2_000,
    memoryMiB: 4_096,
  },
): ContainerRow {
  const pool: Pool = {
    id: "pool-a",
    revision: 1,
    name: "Pool A",
    queue: "ci-linux",
    region: "DE",
    status: "observed",
    desired: 1,
    inFlight: 1,
    observed: 1,
    lastObservedAt: null,
    podCeiling: defaultPodResourceCeiling,
    resourceLimits,
    agentsReadable: true,
    queueAgents: [],
    runners: [
      {
        id: "r-1",
        name: "ci-01",
        state: "ready",
        release: "0.2.0",
        digest: null,
        resourceLimits,
        pods: [
          {
            id: "pod-1",
            region: "DE",
            firstSeenAt: null,
            status: "running",
            agent: null,
            reported,
            cpuCores: 0.5,
            cpuLimitCores: 8,
            ramBytes: 256 * 2 ** 20,
            ramLimitBytes: 32 * 2 ** 30,
            ephemeralBytes: null,
            ephemeralLimitBytes: null,
            egressBytesPerSecond: null,
            containers: [
              {
                id: "c-1",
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
  const runner = pool.runners![0]!;
  const pod = runner.pods[0]!;
  return {
    key: "r-1:pod-1:c-1",
    worker: "ci-01",
    state: "Idle",
    pool,
    runner,
    pod,
    container: pod.containers[0]!,
    agent: null,
  };
}

test("distinguishes Job memory in use from Runner memory in use and reports plain-language limit enforcement modes", () => {
  const baseReported = {
    receivedAt: 1_700_000_000_000,
    memoryBytes: 64 * 2 ** 20,
    memoryPressure: 12,
    oomKills: 0,
    throttledSeconds: 0.5,
    buildsBytes: 4096,
    leftovers: [],
    job: null,
  };

  const supervisorHtml = renderToStaticMarkup(
    <RunnerDiagnostics
      row={makeRow({ ...baseReported, limitEnforcement: "supervisor" })}
    />,
  );
  expect(supervisorHtml).toContain("<dt>Job memory in use</dt><dd>64 MB</dd>");
  expect(supervisorHtml).toContain(
    "<dt>Memory pressure (10 s)</dt><dd>12%</dd>",
  );
  expect(supervisorHtml).not.toContain("Container memory");
  expect(supervisorHtml).toContain("Enforced by runner");
  expect(supervisorHtml).toContain('data-slot="status-badge" data-tone="good"');
  expect(supervisorHtml.toLowerCase()).not.toContain("ceiling");

  for (const mode of ["cgroup-v2", "none", undefined] as const) {
    const reported =
      mode === undefined
        ? baseReported
        : { ...baseReported, limitEnforcement: mode };
    const html = renderToStaticMarkup(
      <RunnerDiagnostics row={makeRow(reported)} />,
    );
    expect(html).toContain("<dt>Runner memory in use</dt><dd>64 MB</dd>");
    expect(html).toContain("<dt>Memory pressure (10 s)</dt><dd>12%</dd>");
    if (mode === "cgroup-v2") {
      expect(html).toContain("Enforced by Linux");
      expect(html).toContain('data-slot="status-badge" data-tone="good"');
    } else if (mode === "none") {
      expect(html).toContain("Not enforced (Bunny&#x27;s maximum applies)");
      expect(html).toContain('data-slot="status-badge" data-tone="attention"');
      expect(html).not.toContain(">Enforced<");
    } else {
      expect(html).toContain(">Awaiting limit report<");
      expect(html).not.toContain(">Enforced<");
    }
    expect(html.toLowerCase()).not.toContain("ceiling");
  }
});

test("shows Awaiting limit report (never Enforced) when limits are configured but runner telemetry has not arrived yet", () => {
  const html = renderToStaticMarkup(<RunnerDiagnostics row={makeRow(null)} />);
  expect(html).toContain("<dt>Limit enforcement</dt>");
  expect(html).toContain(">Awaiting limit report<");
  expect(html).not.toContain(">Enforced<");
  expect(html).not.toContain("Not enforced");
});

test("unready runner with unknown status explains the missing report and preserves read errors", () => {
  const base = makeRow(null);
  const row: ContainerRow = {
    ...base,
    state: "Status unavailable",
    pool: { ...base.pool, routingBackend: "shared" },
    pod: { ...base.pod, status: "unknown", agent: "unknown" },
    container: { ...base.container, ready: false, status: "unknown" },
  };
  const fallback = "Bunny hasn’t confirmed runner status. Refresh to retry.";
  const html = renderToStaticMarkup(
    <RunnerDetail row={row} viewLogs={false} />,
  );
  expect(html).toContain(">Unknown<");
  expect(html).toContain(fallback);
  const failed = renderToStaticMarkup(
    <RunnerDetail
      row={{ ...row, pool: { ...row.pool, agentsReadable: false } }}
      viewLogs={false}
    />,
  );
  expect(failed).toContain(
    "MagicKites couldn&#x27;t read runner status. Refresh to retry.",
  );
  expect(failed).not.toContain(fallback);
});
