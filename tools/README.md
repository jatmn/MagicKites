# Release assets

The release tool builds and validates the project-owned `release.json`, installation templates, and `SHA256SUMS` on your machine. Run it with Bun 1.4.4 from the repository root.

## Gather the image information

Build from a fresh detached checkout of the existing `v<version>` Git tag. For example, run this from the repository root, using a new path for the worktree:

```sh
(
  set -eu
  version=0.1.0-rc.1
  source_commit=$(git rev-parse --verify "refs/tags/v${version}^{commit}")
  git worktree add --detach ../release-checkout "$source_commit"
  cd ../release-checkout
  test -z "$(git status --short)"
  RUNNER_RELEASE="$version" RUNNER_IMAGE="registry.example.test/ci/buildkite-runner:$version" bun run image:build
)
```

Build the optional manager from that same clean checkout with `MANAGER_RELEASE="$version" MANAGER_IMAGE="registry.example.test/ci/buildkite-runner-manager:$version" bun run manager:build`. The runner build takes its files from the checkout, and the release label records the supplied version. The generator checks the tag and reads its committed templates. Use a checkout with the tag and its template objects available locally.

After pushing each pilot image, independently resolve its registry digest and confirm Linux AMD64. For a single manifest, use its digest. For an image index, use the digest of its Linux AMD64 manifest. In either case, pull and smoke-test the image by `repository@sha256:…`. Record the runner's `--version` output from that pulled image as a single line in `agentVersion`.

Save the verified information as a local JSON file. Replace the example repository and placeholder values with your pilot data.

```json
{
  "schemaVersion": 1,
  "version": "0.1.0-rc.1",
  "repository": "registry.example.test/ci/buildkite-runner",
  "platform": "linux/amd64",
  "digest": "sha256:<64 lowercase hex digits>",
  "agentVersion": "<Buildkite agent version from the pulled image>",
  "sourceCommit": "<40-character tagged commit>",
  "templateAsset": "runner.json"
}
```

For a release with a verified manager built from the same Git tag, add its `managerDigest` and set `managerTemplateAsset` to `manager.json`. The manager image uses the runner repository name with `-manager` appended. Omit both manager fields for a runner-only release.

## Generate and validate

```sh
bun install --cwd tools --frozen-lockfile &&
  release_parent=$(mktemp -d) &&
  bun tools/release.ts generate --manifest pilot-manifest.json --out "$release_parent/release-assets" &&
  bun tools/release.ts validate --directory "$release_parent/release-assets"
```

Reserve a new output path under an existing parent directory you control. Use a separate output path for each generation and keep it exclusively available to that invocation until it exits. On POSIX systems, publication can replace an empty directory that another process creates at that path during generation.

Generation makes the complete asset set visible in one step. Validation checks the exact set of regular files, the manifest, digest-pinned references, template shape and byte-for-byte checksums. Keep the generated directory private and unchanged through validation and upload. Upload the files from the validated directory.

Runner templates require one replica and no endpoints. A manager template requires one CDN endpoint for port 3000 and defaults to writes off. Operators supply credentials, region and registry ID at installation.

Before signing in to the manager pilot, configure its CDN endpoint to bypass caching for all application routes. Check that application responses, including redirects and errors, return `Cache-Control: private, no-store`. Only content-hashed UI assets may be cached. While writes are off, use an authorized client to request a private fleet route, then request the same URL from a separate client without its session. Verify that the second client receives a sign-in response or denial with no fleet data. Repeat against the default Bunny hostname. [Manager pilot requirements](../buildkite-magic-containers-plan.md#protect-the-internet-facing-api) · [Bunny CDN cache bypass](https://bunny.net/faq/)

Both commands work locally without registry or GitHub credentials. Publishing the verified assets and promoting a release remain part of the separate operator-controlled release process after the pilot acceptance checks.
