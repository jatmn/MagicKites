# MagicKites

MagicKites runs self-hosted Buildkite agents on Bunny Magic Containers. Buildkite
dispatches jobs and records their results. You deploy the runner images in your
own Bunny account and control their credentials, capacity, and update timing.

## Choose a deployment

| Mode        | What you deploy                                                                                                                                                 | When to use it                                                                                                                             |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| **Manual**  | One Linux AMD64 runner app per Buildkite agent. Each app has one replica in one region and connects outbound to Buildkite.                                      | Run jobs on a self-hosted queue and manage capacity from the Bunny and Buildkite dashboards. [Deploy a manual runner](docs/quickstart.md). |
| **Managed** | A separate manager app with an HTTPS endpoint and a dedicated Bunny Database. The manager creates and retires runner apps through the Bunny and Buildkite APIs. | Run a fleet with schedules, scaling, and a shared operator dashboard. [Deploy the manager](docs/managed-deployment.md).                    |

Managed pools can also [run GitHub Actions jobs directly](docs/github-actions-routing.md)
or share capacity between GitHub Actions and Buildkite.

The repository is preparing for private pilots. There is no published GitHub
release yet. Use the source-build instructions in either guide to push a pinned
Linux AMD64 image to a registry Bunny can pull from. Managed mode starts with
provider writes off. Validate the relevant provider behavior on disposable
resources before enabling writes on your installation.
[Project website](https://magickites.app) · [Custom domains](docs/managed-deployment.md#configure-a-custom-domain) · [Provider capability record](docs/provider-capabilities.md) · [GitHub releases](https://github.com/jatmn/MagicKites/releases)

Use the runner for trusted shell workloads. Jobs share the agent's container
and writable directories. Bunny runners have no local Docker daemon; configure a
[remote BuildKit builder](docs/remote-builder.md) for container image builds (or
route Compose, Testcontainers, Windows, macOS, `arm64`, GPU,
and > 8 vCPU / > 32 GiB jobs to non-Bunny queues). See the
[Bunny runner limits guide](docs/runner-limits.md) for measured disk, `/tmp`,
memory, gVisor, and sizing guidance.

## Implemented on `main`

- The **runner** is a non-root Buildkite agent image with Git and Bash, queue-scoped
  registration, Bunny app and pod tags, and a smoke pipeline for checkout,
  artifacts, failure, cancellation, and parallel jobs.
- **Capacity controls** include Fixed or job-activity scaling, time-zone
  schedules, manual overrides, idle refresh, and pool and fleet limits
  ([Limits glossary](docs/managed-deployment.md#limits-glossary)).
  Activity scaling keeps a warm runner. [Queue scaling](docs/managed-deployment.md#scale-an-idle-queue-to-zero)
  can drain to zero and wake on scheduled jobs with Buildkite advanced queue metrics.
- **Fleet operations** let you spread a pool across regions, roll out runner
  settings and move a live Buildkite pool between queues in one cluster,
  delete pools while keeping their history when enabled, pause or resume an agent, retire or replace
  a runner, and pause or drain the managed fleet. Operations persist across browser and
  manager restarts.
- The **dashboard** uses GitHub sign-in with scoped Read-only, Manager, and
  Admin roles. It shows live and failed jobs, runner history, logs, alerts,
  estimated compute and volume costs, budgets, and operation progress. The dashboard streams fleet and
  activity updates and falls back to polling. Budget actions include warning,
  blocking growth, and draining to a stop.
- The **release tooling** prepares and validates installation assets for
  digest-pinned images. The manager can discover published releases and replace
  runners for upgrades or rollback. Before a create-first replacement retires
  the old runner, the successor must pass a smoke job on Buildkite-only pools
  or renew its supervisor credentials on GitHub Actions and shared pools.

See the [roadmap](buildkite-magic-containers-plan.md) for remaining pilot,
release, and feature work.

## Development and reference

Use Bun 1.5.0 and Bash. Run the package checks from the repository root. The
image smoke checks also need Docker Buildx with Linux AMD64 support. Read
[CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

```sh
bash scripts/verify.sh packages
bash scripts/verify.sh runner
bash scripts/verify.sh runner-image
bash scripts/verify.sh manager
```

- [Runner source](runner/), [shared runner image and toolset](docs/runner-image.md), [GitHub Actions runner mode](docs/github-actions-mode.md), [Bunny runner limits](docs/runner-limits.md), [remote BuildKit builder & supported matrix](docs/remote-builder.md), and [smoke pipeline](examples/smoke/.buildkite/pipeline.yml)
- [Manager configuration and API](apps/manager/server/README.md), [Bunny scoped API key permissions and rotation](docs/managed-deployment.md#rotating-a-bunny-scoped-api-key), and [dashboard](apps/web/README.md)
- [Release asset tooling](tools/README.md) and [deployment templates](templates/)
- [Bun 1.5.0 lint and manager decisions](docs/bun-1.5.md)

## License

This project is **source available** under the **Apache License 2.0 with the
Commons Clause License Condition v1.0**. You may use, study, modify, fork, and
redistribute it under those terms, keeping the required license and attribution
notices. Running it for your own team's or business's Buildkite builds is allowed.

Selling it requires a separate written license from **jatmn**. Under the Commons
Clause, "Sell" includes charging others to host, operate, or support a runner
fleet or management service whose value comes entirely or substantially from this
software. Because the license restricts selling, this project is not OSI open
source.

See [LICENSE.md](LICENSE.md) for the complete terms; this summary does not replace
them. The Buildkite agent base image and other third-party dependencies keep their
own licenses.
