FROM ghcr.io/buildkite/agent:4.13.0-ubuntu-24.04@sha256:d444fff8f3ed02a6db9ee27051e89994e7b978bc9eeecc94a7fec3403f173553 AS base

# The upstream image declares /buildkite as a volume. Keep the runner's state
# and configuration outside it so a runtime mount cannot hide their ownership.
# Install all static runner files and LICENSE.md in a single layer for faster pulls.
RUN --mount=type=bind,source=.,target=/tmp/runner-ctx \
    --mount=type=bind,from=project,source=LICENSE.md,target=/tmp/LICENSE.md \
    groupadd --gid 10001 buildkite-agent \
    && useradd --uid 10001 --gid buildkite-agent --create-home --shell /bin/bash buildkite-agent \
    && install -d -m 0750 -o buildkite-agent -g buildkite-agent \
        /var/lib/buildkite-agent/builds /var/lib/buildkite-agent/plugins /var/lib/buildkite-agent/tmp \
        /var/lib/buildkite-agent/telemetry \
    && install -d -m 0755 /etc/buildkite-agent /etc/buildkite-agent/hooks /etc/ssh/ssh_config.d /usr/share/doc/magickites \
    && install -m 0444 /tmp/runner-ctx/buildkite-agent.cfg /etc/buildkite-agent/buildkite-agent.cfg \
    && install -m 0444 /tmp/runner-ctx/github_known_hosts /etc/ssh/magickites_github_known_hosts \
    && install -m 0444 /tmp/runner-ctx/github_ssh_config /etc/ssh/ssh_config.d/50-magickites-github.conf \
    && install -m 0555 /tmp/runner-ctx/entrypoint.sh /usr/local/bin/bunny-buildkite-entrypoint \
    && install -m 0555 /tmp/runner-ctx/bootstrap.sh /usr/local/bin/bunny-buildkite-bootstrap \
    && install -m 0555 /tmp/runner-ctx/supervise-bootstrap.py /usr/local/bin/bunny-supervise-bootstrap \
    && install -m 0555 /tmp/runner-ctx/limit-job.py /usr/local/bin/bunny-limit-job \
    && install -m 0555 /tmp/runner-ctx/telemetry.sh /usr/local/bin/bunny-telemetry-reporter \
    && install -m 0555 /tmp/runner-ctx/telemetry-mark.sh /usr/local/bin/bunny-telemetry-mark \
    && install -m 0555 /tmp/runner-ctx/cleanup-job.sh /usr/local/bin/bunny-cleanup-job \
    && install -m 0555 /tmp/runner-ctx/hooks/* /etc/buildkite-agent/hooks/ \
    && install -m 0444 /tmp/LICENSE.md /usr/share/doc/magickites/LICENSE.md

ARG RUNNER_RELEASE=dev
LABEL org.opencontainers.image.version="${RUNNER_RELEASE}"
RUN case "$RUNNER_RELEASE" in \
        ''|*[!a-zA-Z0-9._+-]*) printf '%s\n' 'Invalid RUNNER_RELEASE build argument' >&2; exit 1 ;; \
    esac \
    && printf '%s\n' "$RUNNER_RELEASE" > /etc/buildkite-agent/runner-release \
    && chmod 0444 /etc/buildkite-agent/runner-release

ENV HOME=/home/buildkite-agent \
    TMPDIR=/var/lib/buildkite-agent/tmp \
    BUILDKITE_AGENT_CONFIG=/etc/buildkite-agent/buildkite-agent.cfg \
    BUILDKITE_CLEAN_CHECKOUT=true

WORKDIR /home/buildkite-agent
USER buildkite-agent:buildkite-agent
ENTRYPOINT ["/usr/local/bin/bunny-buildkite-entrypoint"]
CMD ["start"]

# BuildKit skips these stages for the default runner.
FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS bun-toolchain
FROM base AS bun-runner
COPY --from=bun-toolchain /usr/local/bin/bun /usr/local/bin/bun
RUN test "$(bun --version)" = "1.4.4"

FROM base AS runner
