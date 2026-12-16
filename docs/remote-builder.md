# Remote BuildKit builder and supported workload matrix

**Bunny Magic Containers runners have no local Docker daemon.** You cannot run a local `dockerd`, Docker-in-Docker, Docker Compose, or Testcontainers inside a Bunny runner container.

For container image builds on Bunny runners:

- **Images with no `RUN` steps** (for example packaging a statically compiled binary or prebuilt assets into a distroless or `scratch` base image) can build natively on the runner and push directly with [`crane`](https://github.com/google/go-containerregistry/tree/main/cmd/crane) or `ko`—no Docker daemon or remote builder required.
- **Images with `RUN` steps** (multi-stage Dockerfiles, package installs, or OCI builds) should point to a **remote BuildKit builder** configured on the pool in MagicKites until native container-build support lands in [Issue #164](https://github.com/jatmn/MagicKites/issues/164).

## Configure a remote builder in MagicKites

Configure optional remote builder settings per pool in the dashboard under **Create pool → Remote image builder (optional)** or **Runner setup → Remote image builder (optional)** (while the pool has no running runners), or through `POST /v1/pools` and `PUT /v1/pools/:id/configuration`.

### Endpoints (`BUILDKIT_HOST` and `DOCKER_HOST`)

- **`BUILDKIT_HOST`** (recommended for `docker buildx --driver remote` and `buildctl`): accepts `tcp://host:port`, `tls://host:port`, or `ssh://[user@]host[:port]`. Use `tcp://host:port` (with mTLS `--driver-opt cacert/cert/key`) for `docker buildx create --driver remote`, or `tls://host:port` / `ssh://[user@]host[:port]` depending on your client.
- **`DOCKER_HOST`** (optional, for remote Docker daemon endpoints): accepts `tcp://host:port`, `tls://host:port`, or `ssh://[user@]host[:port]`.
- Endpoints must not include whitespace, control characters, shell punctuation, or embedded credentials (URLs such as `tcp://user:pass@host:1234` are rejected with HTTP `400` `invalid-remote-builder`).

### Write-only encrypted credentials and trust boundary

Store mTLS certificates, keys, or bearer tokens separately in the pool's **Builder credentials** fields. MagicKites seals credential values at rest in `pools.remote_builder_json` using AES-256-GCM (`SECRETS_KEY`) bound to the pool ID:

- **At rest and in APIs:** Plaintext credentials are never stored in SQLite/Bunny Database, never written to `operations.target_json` audit records, never logged, and never returned by `GET /v1/pools/:id/configuration` or `GET /v1/fleet` (APIs return only `credentialsConfigured` and sorted `credentialKeys`).
- **Runtime trust boundary:** When MagicKites creates a Bunny runner app for the pool, it decrypts the saved builder credentials and passes `BUILDKIT_HOST`, `DOCKER_HOST`, and those credential variables to Bunny as runner container environment variables. Any job running on that pool can read runner environment variables, so scope remote builder credentials to dedicated trusted queues and do not attach shared builder credentials to untrusted pull-request pools.
- **Allowlisted variables only:** Only allowlisted remote-builder variables are accepted (`BUILDKIT_TLS_CA`, `BUILDKIT_TLS_CERT`, `BUILDKIT_TLS_KEY`, `BUILDKIT_TLS_SERVER_NAME`, `BUILDKIT_AUTH_TOKEN`, `BUILDKIT_BEARER_TOKEN`, `DOCKER_TLS_VERIFY`, `DOCKER_CERT_PATH`, `DOCKER_TLS_CA`, `DOCKER_TLS_CERT`, `DOCKER_TLS_KEY`, `DOCKER_AUTH_CONFIG`, `BUILDX_BUILDER_TOKEN`, `BUILDX_BUILDER_SSH_KEY`, `BUILDX_BUILDER_KNOWN_HOSTS`, `REMOTE_BUILDER_TOKEN`). Reserved runner, Buildkite, and system variables (such as `BUILDKITE_AGENT_TOKEN`, `PATH`, or `LD_PRELOAD`) are rejected.

### API example (`PUT /v1/pools/:id/configuration`)

```json
{
  "revision": 1,
  "remoteBuilder": {
    "buildkitHost": "tcp://builder.example.internal:1234",
    "credentials": {
      "BUILDKIT_TLS_CA": "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----",
      "BUILDKIT_TLS_CERT": "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----",
      "BUILDKIT_TLS_KEY": "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"
    }
  }
}
```

When editing a pool in **Runner setup**, the dashboard sends `keepCredentialKeys` automatically to keep existing saved credentials untouched unless you remove or replace a key. When calling `PUT /v1/pools/:id/configuration` directly with a `remoteBuilder` object, you must include `keepCredentialKeys` for any saved keys you want to preserve—omitting `keepCredentialKeys` clears previously saved credentials (while omitting `remoteBuilder` entirely leaves existing settings untouched):

```json
{
  "revision": 2,
  "remoteBuilder": {
    "buildkitHost": "tcp://builder-v2.example.internal:1234",
    "keepCredentialKeys": [
      "BUILDKIT_TLS_CA",
      "BUILDKIT_TLS_CERT",
      "BUILDKIT_TLS_KEY"
    ]
  }
}
```

To remove the remote builder configuration from a pool, send `"remoteBuilder": null`.

## Example `docker buildx` pipeline step (`remote` driver)

Bake the Docker CLI and Buildx plugin into your derived runner image (no local `dockerd` is needed), configure `BUILDKIT_HOST` (for example `tcp://builder.example.internal:1234`) and mTLS credentials on a trusted pool, and register the `remote` Buildx driver in your Buildkite step. Because decrypted pool credentials are present in the runner container environment, run image builds on a dedicated trusted queue.

This example uses **registry layer caching** (`--cache-from` / `--cache-to`) so builds stay fast across ephemeral runners, and passes `GITHUB_TOKEN` via a **BuildKit secret mount** (`--secret id=github_token,env=GITHUB_TOKEN`) instead of a build arg so the secret never lands in image layers or history:

```yaml
steps:
  - label: ":docker: Build and push app image"
    agents:
      queue: ci-linux-build
    command: |
      set -euo pipefail

      # Materialize mTLS PEM credentials from the runner environment into job-scoped TMPDIR.
      tls_dir="$(mktemp -d "${TMPDIR:-/tmp}/buildkit-tls.XXXXXX")"
      chmod 0700 "$tls_dir"
      trap 'rm -rf "$tls_dir"' EXIT
      printf '%s\n' "$BUILDKIT_TLS_CA" > "$tls_dir/ca.pem"
      printf '%s\n' "$BUILDKIT_TLS_CERT" > "$tls_dir/cert.pem"
      printf '%s\n' "$BUILDKIT_TLS_KEY" > "$tls_dir/key.pem"
      chmod 0600 "$tls_dir/key.pem"

      # Configure an ephemeral Buildx builder pointing at the pool's remote BuildKit daemon
      # (for example BUILDKIT_HOST=tcp://builder.example.internal:1234).
      builder_name="remote-${BUILDKITE_JOB_ID}"
      docker buildx create \
        --name "$builder_name" \
        --driver remote \
        --driver-opt "cacert=$tls_dir/ca.pem" \
        --driver-opt "cert=$tls_dir/cert.pem" \
        --driver-opt "key=$tls_dir/key.pem" \
        "$BUILDKIT_HOST"
      trap 'docker buildx rm -f "$builder_name" >/dev/null 2>&1 || true; rm -rf "$tls_dir"' EXIT

      # Fetch GITHUB_TOKEN from Buildkite Secrets (never bake tokens into the image).
      export GITHUB_TOKEN="$(buildkite-agent secret get GITHUB_TOKEN)"

      docker buildx build \
        --builder "$builder_name" \
        --platform linux/amd64 \
        --cache-from "type=registry,ref=ghcr.io/acme/app:buildcache" \
        --cache-to "type=registry,ref=ghcr.io/acme/app:buildcache,mode=max" \
        --secret "id=github_token,env=GITHUB_TOKEN" \
        --tag "ghcr.io/acme/app:${BUILDKITE_COMMIT}" \
        --push \
        .
```

Inside the `Dockerfile`, consume the secret mount in a `tmpfs`-backed temporary Git config (`GIT_CONFIG_GLOBAL`) so the token is **never** written to `~/.gitconfig`, never persisted in any image layer, and never exported to `--cache-to ...,mode=max`:

```dockerfile
# syntax=docker/dockerfile:1
FROM golang:1.24-bookworm AS build
WORKDIR /src
COPY . .
RUN --mount=type=secret,id=github_token \
    --mount=type=tmpfs,target=/run/git-tmp,mode=0700 \
    GIT_CONFIG_GLOBAL=/run/git-tmp/gitconfig \
    sh -eu -c 'git config --global url."https://x-access-token:$(cat /run/secrets/github_token)@github.com/".insteadOf "https://github.com/" && go build -o /out/app ./cmd/app'

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/app /app
ENTRYPOINT ["/app"]
```

### No-`RUN` images with native build + `crane`

When your build produces a standalone binary and only needs to append a layer onto a base image, you can skip remote BuildKit completely:

```sh
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o dist/app ./cmd/app
tar -cf dist/layer.tar -C dist app
crane append \
  -b gcr.io/distroless/static-debian12:nonroot \
  -f dist/layer.tar \
  -t "ghcr.io/acme/app:${BUILDKITE_COMMIT}"
```

## Supported workload matrix

Route Buildkite queues based on what Bunny Magic Containers supports today:

| Capability / workload         | Bunny Magic Containers (MagicKites)                                                                                                      | Existing non-Bunny runners                                 |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| **OS & architecture**         | **Linux `x86_64` (`linux/amd64`)**                                                                                                       | **Windows**, **macOS**, **`arm64`**                        |
| **Compute size**              | Up to **8 vCPU / 32 GiB RAM** per pod (1 vCPU / 4 GiB on trial accounts)                                                                 | **Larger sizes (> 8 vCPU or > 32 GiB RAM)**                |
| **Accelerators**              | CPU only                                                                                                                                 | **GPU** workloads                                          |
| **Local Docker daemon**       | **No local Docker daemon** (gVisor sandbox)                                                                                              | Local `dockerd`, Docker-in-Docker, Compose, Testcontainers |
| **Container image builds**    | Supported via **remote BuildKit builder** (`BUILDKIT_HOST` / `docker buildx --driver remote`) or native build + `crane` (no `RUN` steps) | Local `docker build` / `docker buildx`                     |
| **Database / cache services** | Static sidecars on `localhost` ([sidecar guide](quickstart.md#multi-container-sidecars-postgres-on-localhost-and-storage-guidance))      | Dynamic per-job Compose / Testcontainers                   |
| **Temporary disk**            | Fixed **10 GiB** per container (+ 64 GiB RAM-backed `/tmp`, optional 1–100 GB persistent volumes at 10 MB/s)                             | Larger local NVMe / EBS scratch disks                      |

Keep **Windows**, **macOS**, **`arm64`**, **GPU**, **> 8 vCPU / > 32 GiB**, and local Docker/Testcontainers jobs on your existing non-Bunny queues.

## Related guides

- [Bunny runner limits and how to work within them](runner-limits.md)
- [Deploy a manual runner, custom runner images, sidecars, and storage guidance](quickstart.md)
- [Deploy the manager and configure pools](managed-deployment.md)
