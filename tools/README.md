# Release assets

The release tool builds and validates the project-owned `release.json`, installation templates, and `SHA256SUMS` on your machine. Run it with Bun 1.4.4 from the repository root.

## Gather the image information

Use the existing `v<version>` Git tag for the image's source commit. For example, resolve `v0.1.0-rc.1` with `git rev-parse 'refs/tags/v0.1.0-rc.1^{commit}'`. The generator checks the tag and reads its committed templates, so later template edits in your working copy have no effect.

Before generating assets for a private pilot, verify the image was built from the tagged commit and independently resolve its registry digest. If the registry tag points to an image index, resolve its Linux AMD64 manifest and smoke-test the pulled image by that digest. Record the Buildkite agent's `--version` output from the pulled image as a single line in `agentVersion`.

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
bun install --cwd tools --frozen-lockfile
bun tools/release.ts generate --manifest pilot-manifest.json --out release-assets
bun tools/release.ts validate --directory release-assets
```

Use a new output directory under an existing parent directory. Validation checks the manifest, digest-pinned references, template shape and byte-for-byte checksums. Runner templates require one replica and no endpoints. A manager template requires one CDN endpoint for port 3000 and defaults to writes off. Operators supply credentials, region and registry ID at installation.

Both commands work locally without registry or GitHub credentials. Publishing the verified assets and promoting a release remain part of the separate operator-controlled release process after the pilot acceptance checks.
