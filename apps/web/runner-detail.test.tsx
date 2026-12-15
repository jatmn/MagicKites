import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { defaultPodResourceCeiling } from "../../packages/control/store/runner-resources.ts";
import type { ContainerRow, Pool } from "./fleet-model.ts";
import { RunnerDetail } from "./runner-detail.tsx";

function makeRow(
  reported: ContainerRow["pod"]["reported"],
  resourceLimits: ContainerRow["runner"]["resourceLimits"] = { cpuMillis: 2_000, memoryMiB: 4_096 },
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
    runners: [{
      id: "r-1",
      name: "ci-01",
      state: "ready",
      release: "0.2.0",
      digest: null,
      resourceLimits,
      pods: [{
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
        containers: [{ id: "c-1", name: "runner", ready: true, restarts: 0, exitCode: null }],
      }],
    }],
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

test("labels memory as Supervised job memory under supervisor enforcement and Container memory otherwise", () => {
  const baseReported = {
    receivedAt: 1_700_000_000_000,
    memoryBytes: 64 * 2 ** 20,
    memoryPressure: null,
    oomKills: 0,
    throttledSeconds: 0.5,
    buildsBytes: 4096,
    leftovers: [],
    job: null,
  };

  const supervisorHtml = renderToStaticMarkup(
    <RunnerDetail row={makeRow({ ...baseReported, limitEnforcement: "supervisor" })} viewLogs={false} />,
  );
  expect(supervisorHtml).toContain("<dt>Supervised job memory</dt><dd>64 MiB</dd>");
  expect(supervisorHtml).not.toContain("Container memory");
  expect(supervisorHtml).toContain("Enforced (in-container supervisor)");
  expect(supervisorHtml).toContain('class="badge good"');
  expect(supervisorHtml.toLowerCase()).not.toContain("ceiling");

  for (const mode of ["cgroup-v2", "none", undefined] as const) {
    const reported = mode === undefined ? baseReported : { ...baseReported, limitEnforcement: mode };
    const html = renderToStaticMarkup(<RunnerDetail row={makeRow(reported)} viewLogs={false} />);
    expect(html).toContain("<dt>Container memory</dt><dd>64 MiB</dd>");
    expect(html).not.toContain("Supervised job memory");
    if (mode === "cgroup-v2") {
      expect(html).toContain("Enforced (cgroup v2)");
      expect(html).toContain('class="badge good"');
    } else if (mode === "none") {
      expect(html).toContain("Not enforced (pod maximum applies)");
      expect(html).toContain('class="badge attention"');
      expect(html).not.toContain(">Enforced<");
    } else {
      expect(html).toContain(">Unverified<");
      expect(html).not.toContain(">Enforced<");
    }
    expect(html.toLowerCase()).not.toContain("ceiling");
  }
});

test("shows Unverified (never Enforced) when limits are configured but runner telemetry has not arrived yet", () => {
  const html = renderToStaticMarkup(<RunnerDetail row={makeRow(null)} viewLogs={false} />);
  expect(html).toContain("<dt>Limit enforcement</dt>");
  expect(html).toContain(">Unverified<");
  expect(html).not.toContain(">Enforced<");
  expect(html).not.toContain("Not enforced");
});
