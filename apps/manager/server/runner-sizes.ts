import type { AuthenticatedPrincipal } from "../auth/github.ts";
import type { GitHubGrants } from "../auth/grants.ts";
import type { BatchRunner } from "../../../packages/control/store/batch.ts";
import {
  minimumPodResourceCeiling,
  parseRunnerSizeSettings,
  type PodResourceCeiling,
} from "../../../packages/control/store/runner-resources.ts";
import {
  readRunnerSizeSettings,
  saveRunnerSizeSettings,
} from "../../../packages/control/store/runner-sizes.ts";

export interface RunnerSizeRoutesOptions {
  readPrincipal(request: Request): Promise<AuthenticatedPrincipal | null>;
  grants: GitHubGrants;
  store: BatchRunner;
  readPodCeiling?(): Promise<PodResourceCeiling>;
}

function reply(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

/**
 * `GET` and `PUT /v1/settings/runner-sizes`. Every signed-in role reads the
 * named sizes so size displays can show them. Saving needs the installation
 * `create-pool` capability and the revision the editor read.
 */
export function createRunnerSizeRoutes(options: RunnerSizeRoutesOptions) {
  const readPodCeiling =
    options.readPodCeiling ?? (async () => minimumPodResourceCeiling);

  async function view() {
    const [settings, podCeiling] = await Promise.all([
      readRunnerSizeSettings(options.store),
      readPodCeiling(),
    ]);
    return { ...settings, podCeiling };
  }

  return async function route(request: Request): Promise<Response> {
    try {
      const user = await options.readPrincipal(request);
      if (!user || !options.grants.summarize(user))
        return reply({ error: "authentication-required" }, 401);
      if (request.method === "GET") return reply(await view());
      if (request.method !== "PUT")
        return reply({ error: "method-not-allowed" }, 405);
      if (!options.grants.allows(user, "create-pool", { kind: "installation" }))
        return reply({ error: "forbidden" }, 403);
      if (
        !request.headers
          .get("Content-Type")
          ?.toLowerCase()
          .startsWith("application/json")
      )
        return reply({ error: "json-required" }, 415);
      const body = (await request.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      if (typeof body !== "object" || body === null || Array.isArray(body))
        return reply({ error: "invalid-body" }, 400);
      const revision = body.revision;
      if (
        typeof revision !== "number" ||
        !Number.isSafeInteger(revision) ||
        revision < 0
      )
        return reply({ error: "invalid-field", field: "revision" }, 400);
      const parsed = parseRunnerSizeSettings(body, await readPodCeiling());
      if ("issue" in parsed)
        return reply({ error: "invalid-field", ...parsed.issue }, 422);
      const saved = await saveRunnerSizeSettings(
        options.store,
        revision,
        parsed.value,
      );
      if (saved === null)
        return reply({ error: "revision-conflict", ...(await view()) }, 409);
      return reply(await view());
    } catch {
      return reply({ error: "runner-sizes-unavailable" }, 503);
    }
  };
}
