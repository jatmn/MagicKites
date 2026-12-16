import { expect, test } from "bun:test";
import { GitHubReleaseClient, ReleaseCheckError } from "./releases.ts";

const digest = (c: string) => `sha256:${c.repeat(64)}`;
const manifest = (version: string) => ({
  schemaVersion: 1,
  version,
  repository: "ghcr.io/jatmn/runner",
  platform: "linux/amd64",
  digest: digest("b"),
  agentVersion: "3.90.0",
  sourceCommit: "a".repeat(40),
  templateAsset: "runner.json",
  managerDigest: digest("d"),
  managerTemplateAsset: "manager.json",
});
const entry = (tag: string, extra: Record<string, unknown> = {}) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  published_at: "2027-01-10T00:00:00Z",
  body: `Notes for ${tag}`,
  html_url: `https://github.com/jatmn/MagicKites/releases/tag/${tag}`,
  assets: [
    {
      name: "release.json",
      browser_download_url: `https://github.com/jatmn/MagicKites/releases/download/${tag}/release.json`,
    },
  ],
  ...extra,
});

function client(listing: unknown, assets: Record<string, unknown> = {}) {
  const requests: Array<{ url: string; headers: Headers }> = [];
  const fetch = (async (url: string, init: RequestInit) => {
    requests.push({ url, headers: new Headers(init.headers) });
    if (url.startsWith("https://api.github.com/"))
      return Response.json(listing);
    const tag = /download\/(v[^/]+)\//.exec(url)?.[1];
    return tag && tag in assets
      ? Response.json(assets[tag])
      : new Response("missing", { status: 404 });
  }) as unknown as typeof globalThis.fetch;
  return {
    releases: new GitHubReleaseClient({
      repository: "jatmn/MagicKites",
      fetch,
    }),
    requests,
  };
}

test("the stable channel skips drafts and prereleases and reads the release's manifest", async () => {
  const { releases, requests } = client(
    [
      entry("v0.3.0-rc.1", { prerelease: true }),
      entry("v0.2.5", { draft: true }),
      entry("v0.2.0"),
    ],
    { "v0.3.0-rc.1": manifest("0.3.0-rc.1"), "v0.2.0": manifest("0.2.0") },
  );
  const stable = await releases.latest("stable");
  expect(stable).toMatchObject({
    tag: "v0.2.0",
    prerelease: false,
    notes: "Notes for v0.2.0",
    manifest: { version: "0.2.0", digest: digest("b") },
  });
  expect(requests[0]!.url).toBe(
    "https://api.github.com/repos/jatmn/MagicKites/releases?per_page=20",
  );
  // A generic client name and no credentials.
  expect(
    requests.every(
      ({ headers }) =>
        headers.get("User-Agent") === "buildkite-magic-containers-manager" &&
        !headers.has("Authorization"),
    ),
  ).toBe(true);
  expect(await releases.latest("prerelease")).toMatchObject({
    tag: "v0.3.0-rc.1",
    prerelease: true,
  });
});

test("a manifest that doesn't match its release, a foreign asset host or a failed request is refused", async () => {
  const refused = async (
    listing: unknown,
    assets: Record<string, unknown> = {},
  ) => {
    const error = await client(listing, assets)
      .releases.latest("stable")
      .catch((caught) => caught);
    expect(error).toBeInstanceOf(ReleaseCheckError);
    return (error as ReleaseCheckError).kind;
  };
  expect(
    await refused([entry("v0.2.0")], { "v0.2.0": manifest("0.1.0") }),
  ).toBe("invalid-response");
  expect(
    await refused([entry("v0.2.0")], {
      "v0.2.0": { ...manifest("0.2.0"), digest: "sha256:short" },
    }),
  ).toBe("invalid-response");
  expect(
    await refused([
      entry("v0.2.0", {
        assets: [
          {
            name: "release.json",
            browser_download_url: "https://evil.example/v0.2.0/release.json",
          },
        ],
      }),
    ]),
  ).toBe("invalid-response");
  expect(await refused([entry("v0.2.0")])).toBe("unavailable");
  expect(await refused([entry("v0.2.0", { prerelease: true })])).toBe(
    "no-release",
  );
  expect(await refused({ message: "rate limited" })).toBe("invalid-response");
  expect(() => new GitHubReleaseClient({ repository: "not a repo" })).toThrow(
    RangeError,
  );
});

test("reuses ETag conditional responses and cached manifests across checks", async () => {
  const seen: Array<{ url: string; ifNoneMatch: string | null }> = [];
  const fetch = (async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    seen.push({ url, ifNoneMatch: headers.get("If-None-Match") });
    if (url.startsWith("https://api.github.com/")) {
      if (headers.get("If-None-Match") === 'W/"rel-etag"')
        return new Response(null, { status: 304 });
      return Response.json([entry("v0.2.0")], {
        headers: { ETag: 'W/"rel-etag"' },
      });
    }
    return Response.json(manifest("0.2.0"));
  }) as unknown as typeof globalThis.fetch;
  const releases = new GitHubReleaseClient({
    repository: "jatmn/MagicKites",
    fetch,
  });
  const first = await releases.latest("stable");
  const second = await releases.latest("stable");
  expect(second).toEqual(first);
  expect(seen).toEqual([
    {
      url: "https://api.github.com/repos/jatmn/MagicKites/releases?per_page=20",
      ifNoneMatch: null,
    },
    {
      url: "https://github.com/jatmn/MagicKites/releases/download/v0.2.0/release.json",
      ifNoneMatch: null,
    },
    {
      url: "https://api.github.com/repos/jatmn/MagicKites/releases?per_page=20",
      ifNoneMatch: 'W/"rel-etag"',
    },
  ]);
});
