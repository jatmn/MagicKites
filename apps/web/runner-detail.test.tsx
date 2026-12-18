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

test("Runner details group fields into compact widgets with each limit shown once and IDs in a plain list", () => {
  const base = makeRow(null);
  const firstSeenAt = Date.UTC(2026, 0, 2, 3, 4, 5);
  const row: ContainerRow = { ...base, pod: { ...base.pod, firstSeenAt } };
  const html = renderToStaticMarkup(<RunnerDiagnostics row={row} />);
  const titles = [...html.matchAll(/data-slot="card-title">([^<]*)</g)].map(
    ([, title]) => title,
  );
  expect(titles).toEqual(["Agent &amp; status", "Resources", "Runner info"]);
  expect(html).not.toContain("Runtime &amp; IDs");
  // Resources spans two grid columns so its gauges have room; Runner info spans the row.
  const cards = [
    ...html.matchAll(
      /<div data-slot="runner-detail-widget"[^>]*><section data-slot="runner-detail-card"[^>]*>[\s\S]*?<\/section><\/div>/g,
    ),
  ].map(([card]) => card);
  expect(cards.map((card) => card.match(/col-span-(2|full)/)?.[0])).toEqual([
    undefined,
    "col-span-2",
    "col-span-full",
  ]);
  expect(cards[1]).toContain("minmax(min(100%,15rem),1fr)");
  expect(cards[0]).toContain("minmax(min(100%,9rem),1fr)");
  // Limits appear only inside the used / limit readings.
  expect(html).not.toMatch(/<dt>(CPU|Memory) limit<\/dt>/);
  expect(html.match(/<dt>CPU used \/ limit<\/dt>/g)).toHaveLength(1);
  expect(html.match(/<dt>Memory used \/ limit<\/dt>/g)).toHaveLength(1);
  expect(html).toContain("2 cores");
  // A live runner shows when it was first seen instead of a dash.
  expect(html).toContain(`<dt>First seen <button`);
  expect(html).toContain(`dateTime="${new Date(firstSeenAt).toISOString()}"`);
  // IDs and raw provider states sit in one plain list after the widgets, not in a card.
  const ids = html.slice(html.indexOf('data-slot="detail-list"'));
  expect(html.indexOf('data-slot="detail-list"')).toBeGreaterThan(
    html.lastIndexOf("</section>"),
  );
  for (const label of [
    "Bunny runner status",
    "Bunny service status",
    "Runner ID",
    "Pod ID",
    "Container ID",
    "Agent ID",
    "Runner image ID",
  ])
    expect(ids).toContain(`>${label}</dt>`);
  for (const card of cards) expect(card).not.toContain("<dt>Runner ID</dt>");
});

test("Runner details split the runner's own report into focused widgets", () => {
  const reported = {
    receivedAt: 1_700_000_000_000,
    memoryBytes: 64 * 2 ** 20,
    memoryPressure: 12,
    oomKills: 1,
    throttledSeconds: 0.5,
    buildsBytes: 4096,
    leftovers: ["sleep"],
    limitEnforcement: "cgroup-v2" as const,
    cleanupOutcome: "ok" as const,
    postCleanupBytes: 2048,
    ephemeralUsedBytes: 8192,
    job: { id: "job-1", peakMemoryBytes: 128 * 2 ** 20, cpuSeconds: 3.25 },
  };
  const html = renderToStaticMarkup(
    <RunnerDiagnostics row={makeRow(reported)} />,
  );
  const cards = new Map(
    [
      ...html.matchAll(
        /<div data-slot="runner-detail-widget"[^>]*><section data-slot="runner-detail-card"[^>]*>[\s\S]*?data-slot="card-title">([^<]*)<[\s\S]*?<\/section><\/div>/g,
      ),
    ].map(([card, title]) => [title, card]),
  );
  // Agent & status beside the wide Resources, the three report widgets in one row, then Runner info across the grid.
  expect([...cards.keys()]).toEqual([
    "Agent &amp; status",
    "Resources",
    "Job usage",
    "Limits &amp; throttling",
    "Disk &amp; cleanup",
    "Runner info",
  ]);
  expect(cards.get("Runner info")).toContain("col-span-full");
  expect(html).toContain("items-start");
  expect(html).not.toContain("Reported by the runner<");
  const expected: Record<string, string[]> = {
    "Job usage": [
      "Reported",
      "Most memory this job used",
      "CPU time this job used",
      "Runner memory in use",
    ],
    "Limits &amp; throttling": [
      "Limit enforcement",
      "Memory pressure (10 s)",
      "Jobs stopped for running out of memory",
      "Time slowed by the CPU limit",
    ],
    "Disk &amp; cleanup": [
      "Build files size",
      "Temporary disk (runner)",
      "Post-job cleanup",
      "Post-cleanup disk",
      "Programs still running after the last job",
    ],
  };
  for (const [title, labels] of Object.entries(expected)) {
    const card = cards.get(title) ?? "";
    const found = [...card.matchAll(/<dt>([^<]+?)(?: <button|<\/dt>)/g)].map(
      ([, label]) => label,
    );
    expect(found).toEqual(labels);
    // Each widget is marked as the runner's own report beside its title.
    expect(card).toMatch(
      /data-slot="card-title">[^<]*<\/h2><button[^>]*aria-label="Reported by the runner itself/,
    );
  }
  expect(cards.get("Job usage")).toContain("128 MB");
  expect(cards.get("Job usage")).toContain("3.3 CPU-seconds");
  expect(cards.get("Disk &amp; cleanup")).toContain("<dd>Passed</dd>");
  expect(cards.get("Disk &amp; cleanup")).toContain("<dd>sleep</dd>");
});
