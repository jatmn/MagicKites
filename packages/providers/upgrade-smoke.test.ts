import { expect, test } from "bun:test";
import { BuildkiteUpgradeSmoke } from "./upgrade-smoke.ts";

test("accepts only a passed, targeted smoke job on the expected registration", async () => {
  const target = {
    requestId: "test-op",
    appId: "runner-app",
    podId: "runner-pod",
    queue: "ci-linux",
    agentId: "expected",
  };
  let agentId = "different";
  const client = new BuildkiteUpgradeSmoke({
    organization: "example",
    pipeline: "smoke",
    token: "test-token",
    fetch: async (input, init) => {
      const url = new URL(input);
      expect(url.origin).toBe("https://api.buildkite.com");
      if (init.method === "POST") {
        expect(JSON.parse(String(init.body))).toMatchObject({
          meta_data: { "magickites-upgrade": target.requestId },
          env: {
            MAGICKITES_SMOKE_APP: target.appId,
            MAGICKITES_SMOKE_POD: target.podId,
            MAGICKITES_SMOKE_QUEUE: target.queue,
          },
        });
        return Response.json({ number: 1 }, { status: 201 });
      }
      if (url.pathname.endsWith("/smoke"))
        return Response.json({ cluster_id: "cluster-a" });
      expect(url.searchParams.get("meta_data[magickites-upgrade]")).toBe(
        target.requestId,
      );
      return Response.json([
        {
          meta_data: { "magickites-upgrade": target.requestId },
          state: "passed",
          jobs: [
            {
              type: "script",
              step_key: "magickites-upgrade-smoke",
              state: "passed",
              exit_status: 0,
              agent: { id: agentId },
              agent_query_rules: [
                "queue=ci-linux",
                "bunny-app-id=runner-app",
                "bunny-pod-id=runner-pod",
              ],
            },
          ],
        },
      ]);
    },
  });
  expect(await client.matchesCluster("cluster-b")).toBe(false);
  expect(await client.matchesCluster("cluster-a")).toBe(true);
  await client.start(target);
  expect(await client.read(target)).toBe("failed");
  agentId = target.agentId;
  expect(await client.read(target)).toBe("passed");
});
