# Release assets

The release tool builds and validates the project-owned `release.json`, installation templates, and `SHA256SUMS` on your machine. Run it with Bun 1.5.0 from the repository root.

## Upgrade notes

For every PR that adds, changes or requires an environment variable, feature
flag or grant, update the [operator reference](../docs/managed-deployment.md#manager-environment-and-grants)
and include **Upgrade notes** in the PR. Give the name, default or built-in
role and scope, accepted values, effect and any action required to use the
feature. Include the exact setting or grant and any rollout or rollback
prerequisites. Say when no operator action is needed. Use placeholders for
credentials and deployment details.

Before publishing each release, compare the changes since the previous release
with the [manager configuration](../apps/manager/server/config.ts) and
[grant policy](../apps/manager/auth/grants.ts). Verify that the operator
reference covers each change and include every new, changed or newly required
setting and grant in the release notes under **Upgrade notes**. State what
operators must set or grant, the default and when to apply the change.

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

Before signing in to the manager pilot, configure the Pull Zone's edge cache and browser response header. Use the public HTTPS endpoint to confirm that the dashboard, unauthenticated fleet API and sign-in redirect return `Cache-Control: private, no-store` without a cache hit. Only content-hashed UI assets may be cached. While writes are off, verify that a separate client without the session cannot read a warmed private fleet response, including through the default Bunny hostname. [CDN setup](../docs/managed-deployment.md#configure-the-managers-cdn-cache-policy) · [Manager preflight](../docs/managed-deployment.md#validate-before-enabling-writes)

Both commands work locally without registry or GitHub credentials. Publishing the verified assets and promoting a release remain part of the separate operator-controlled release process after the pilot acceptance checks.

## Experimental Buildkite Stacks preview

Compare job-level demand against Queue mode without changing the manager.
Run offline from the repository root with a sanitized scheduled-jobs page.

```sh
bun --no-env-file tools/stacks-preview.ts --file tools/stacks-sample.json \
  --queue linux --queue-id 11111111-0000-4000-8000-000000000000 --slots 2 --tag os=linux
```

The example has two distinct jobs. Only one matches. The tool accepts exact
tag matches, counts a UUID once and caps proposed slots at the supplied
available capacity (0–100). A paused queue proposes zero. Unrecognized rules
including wildcards count as unmatched. The report includes aggregate counts only.

Use `--queue` for the queue key and `--tag key=value` for each exact custom
tag. Quote values with spaces, for example `--tag 'image=Linux VM/amd64:22.04'`.
The planner rejects wildcards and the runner’s reserved keys (`queue`,
`bunny-app-id`, `bunny-pod-id`, `bunny-region` and `runner-release`) in any
letter case. Queue UUIDs ignore case. Queue keys and tag matches stay exact.

The planner cannot verify the agent’s tags from the scheduled-jobs page.
Omitted tags, including runner-generated metadata, can hide eligible jobs.
Extra tags can overstate demand.

For a previously registered custom stack, replace `--file ...` with
`--stack STACK_KEY`, use the actual queue UUID and key, and provide
`BUILDKITE_STACK_AGENT_TOKEN` in the process environment. This makes one
GET to [scheduled jobs](https://buildkite.com/docs/apis/agent-api/stacks).
The CLI warns on stderr before a live read because polling can mark the queue
Connected even with no runners available. Stdout stays JSON only. The tool
doesn't register a stack, fetch commands, reserve jobs, issue tokens or
create runners. It has no automatic path to the manager.

### Decision for a future executor

Keep Queue mode for general deployments. A filtered first page can show
which jobs match a specialized runner, but pages are eventually consistent.
Reservations hide work and pagination can miss arrivals. Never use an empty
page to authorize retirement. Compare the proposal against actual eligible
jobs, queue wait and startup cost before considering a separate executor.

That executor would need an exclusive queue and durable job ownership.
Reserve only admitted slots, record the returned subset, and reconcile
timeouts and canceled jobs before retrying. Renew reservations during slow
starts. Issue a short-lived job acquisition token only when capacity is
ready, then launch a single-job agent with `--acquire-job`. Keep the cluster
token in the controller. The existing runner registers immediately, so
that handoff needs a separate startup path. Confirm job completion and
artifact upload before releasing capacity. Keep normal quotas, budgets,
lease fencing and retirement checks throughout.
