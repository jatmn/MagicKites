FROM ghcr.io/buildkite/agent:4.13.0-ubuntu-24.04@sha256:d444fff8f3ed02a6db9ee27051e89994e7b978bc9eeecc94a7fec3403f173553

ARG RUNNER_RELEASE=dev
LABEL org.opencontainers.image.version="${RUNNER_RELEASE}"

# The upstream image declares /buildkite as a volume. Keep the runner's state
# and configuration outside it so a runtime mount cannot hide their ownership.
RUN groupadd --gid 10001 buildkite-agent \
    && useradd --uid 10001 --gid buildkite-agent --create-home --shell /bin/bash buildkite-agent \
    && install -d -m 0750 -o buildkite-agent -g buildkite-agent \
        /var/lib/buildkite-agent/builds /var/lib/buildkite-agent/plugins /var/lib/buildkite-agent/tmp \
        /var/lib/buildkite-agent/telemetry \
    && install -d -m 0755 /etc/buildkite-agent /etc/buildkite-agent/hooks \
    && case "$RUNNER_RELEASE" in \
        ''|*[!a-zA-Z0-9._+-]*) printf '%s\n' 'Invalid RUNNER_RELEASE build argument' >&2; exit 1 ;; \
       esac \
    && printf '%s\n' "$RUNNER_RELEASE" > /etc/buildkite-agent/runner-release \
    && chmod 0444 /etc/buildkite-agent/runner-release

COPY --chmod=0444 buildkite-agent.cfg /etc/buildkite-agent/buildkite-agent.cfg
# Trust GitHub's published host keys for native SSH checkout on a fresh pod.
COPY --chmod=0444 github_known_hosts /etc/ssh/magickites_github_known_hosts
COPY --chmod=0444 github_ssh_config /etc/ssh/ssh_config.d/50-magickites-github.conf
COPY --chmod=0555 check-github-host-key.sh /usr/local/bin/magickites-check-github-host-key
COPY --chmod=0555 entrypoint.sh /usr/local/bin/bunny-buildkite-entrypoint
COPY --chmod=0555 bootstrap.sh /usr/local/bin/bunny-buildkite-bootstrap
# Runner telemetry: the reporter the entrypoint starts when the manager set it
# up, and the global hooks that record job phases for it.
COPY --chmod=0555 telemetry.sh /usr/local/bin/bunny-telemetry-reporter
COPY --chmod=0555 telemetry-mark.sh /usr/local/bin/bunny-telemetry-mark
COPY --chmod=0555 hooks/ /etc/buildkite-agent/hooks/
# Image recipients get the project license. Builds pass the repository root as
# the "project" build context.
COPY --from=project --chmod=0444 LICENSE.md /usr/share/doc/magickites/LICENSE.md

ENV HOME=/home/buildkite-agent \
    TMPDIR=/var/lib/buildkite-agent/tmp \
    BUILDKITE_AGENT_CONFIG=/etc/buildkite-agent/buildkite-agent.cfg \
    BUILDKITE_CLEAN_CHECKOUT=true

WORKDIR /home/buildkite-agent
USER buildkite-agent:buildkite-agent
ENTRYPOINT ["/usr/local/bin/bunny-buildkite-entrypoint"]
CMD ["start"]
