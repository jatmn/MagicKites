import { parseReleaseManifest, type ReleaseManifest } from "./release-manifest.ts";

/** A published release: its manifest, notes and page. Notes are the release's Markdown, shown as text. */
export interface PublishedRelease {
  tag: string;
  prerelease: boolean;
  publishedAt: string | null;
  url: string;
  notes: string;
  manifest: ReleaseManifest;
}

export type ReleaseChannel = "stable" | "prerelease";

const repositoryPattern = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const maxManifestBytes = 64 * 1024;
const maxNotesCharacters = 20_000;

export class ReleaseCheckError extends Error {
  constructor(readonly kind: "unavailable" | "invalid-response" | "no-release") {
    super(kind);
    this.name = "ReleaseCheckError";
  }
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new ReleaseCheckError("invalid-response");
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * Reads the project's published releases from GitHub: the newest release on
 * the chosen channel and its `release.json` asset, validated against the
 * project schema. Stable skips prereleases; the prerelease channel takes them
 * too. Nothing here needs credentials.
 */
export class GitHubReleaseClient {
  readonly #repository: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: { repository: string; fetch?: typeof fetch; timeoutMs?: number }) {
    if (!repositoryPattern.test(options.repository)) throw new RangeError("Invalid release repository");
    this.#repository = options.repository;
    this.#fetch = options.fetch ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? 10_000;
  }

  async #get(url: string, accept: string): Promise<Response> {
    let response: Response;
    try {
      response = await this.#fetch(url, {
        // A generic client name; nothing about this installation is sent.
        headers: { Accept: accept, "User-Agent": "buildkite-magic-containers-manager" },
        redirect: "follow",
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch {
      throw new ReleaseCheckError("unavailable");
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new ReleaseCheckError("unavailable");
    }
    return response;
  }

  async latest(channel: ReleaseChannel): Promise<PublishedRelease> {
    const listing = await this.#get(`https://api.github.com/repos/${this.#repository}/releases?per_page=20`, "application/vnd.github+json");
    let releases: unknown;
    try {
      // Twenty releases with long notes; GitHub allows about 125,000 characters each.
      releases = JSON.parse(await readCapped(listing, 16 * 1024 * 1024));
    } catch (error) {
      if (error instanceof ReleaseCheckError) throw error;
      throw new ReleaseCheckError("invalid-response");
    }
    if (!Array.isArray(releases)) throw new ReleaseCheckError("invalid-response");
    const release = releases.find((entry): entry is Record<string, unknown> =>
      typeof entry === "object" && entry !== null && (entry as Record<string, unknown>).draft !== true &&
      (channel === "prerelease" || (entry as Record<string, unknown>).prerelease !== true));
    if (!release) throw new ReleaseCheckError("no-release");
    const assets = Array.isArray(release.assets) ? release.assets as Array<Record<string, unknown>> : [];
    const asset = assets.find((entry) => entry?.name === "release.json");
    const download = typeof asset?.browser_download_url === "string" ? asset.browser_download_url : null;
    const tag = typeof release.tag_name === "string" ? release.tag_name : null;
    const page = typeof release.html_url === "string" ? release.html_url : null;
    if (!download || !tag || !page || !download.startsWith("https://github.com/") || !page.startsWith("https://github.com/")) {
      throw new ReleaseCheckError("invalid-response");
    }
    let manifest: ReleaseManifest;
    try {
      manifest = parseReleaseManifest(JSON.parse(await readCapped(await this.#get(download, "application/octet-stream"), maxManifestBytes)));
    } catch (error) {
      if (error instanceof ReleaseCheckError && error.kind === "unavailable") throw error;
      throw new ReleaseCheckError("invalid-response");
    }
    // The manifest must describe the release it was published with.
    if (tag.replace(/^v/, "") !== manifest.version) throw new ReleaseCheckError("invalid-response");
    return {
      tag,
      prerelease: release.prerelease === true,
      publishedAt: typeof release.published_at === "string" ? release.published_at : null,
      url: page,
      notes: typeof release.body === "string" ? release.body.slice(0, maxNotesCharacters) : "",
      manifest,
    };
  }
}
